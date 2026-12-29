import dotenv from 'dotenv';
import { existsSync } from 'node:fs';
import path from 'node:path';

dotenv.config();

const localEnv = path.resolve(process.cwd(), '.env.local');
if (existsSync(localEnv)) {
  dotenv.config({ path: localEnv, override: true });
}
